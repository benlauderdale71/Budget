import { useState } from "react";
import { Link } from "react-router-dom";
import { addDays } from "@budgetcents/domain/dates";
import type { WorkspacePayload } from "@budgetcents/domain/household-planning";
import { api, downloadFile } from "../api.js";
import { todayISO } from "../format.js";
import { scoped, useSession } from "../session.js";
import { ErrorNote, Field, Money, Notice, Page, useLoad } from "../ui.js";
import { WorkspaceTasks } from "./HouseholdPlanning.js";
import { WorkspaceLibrary, type SavedWorkspace, type WorkspaceList } from "./PlanningWorkspace.js";
import { EmergencyHandoffInbox, EmergencyHandoffSetup } from "./EmergencyHandoff.js";

type Handoff = Extract<WorkspacePayload, { kind: "handoff" }>;
type Bill = { id: string; kind: string; status: string; name: string; date: string; amountMinor: number };
const empty: Handoff = { kind: "handoff", recipientId: "", expires: "", tasks: [], contacts: "", instructions: "", documentIds: [] };

export function FinancialHandoff() {
  const s = useSession();
  return <Page title="Household financial handoff" lede="Prepare the bills, contacts and files a trusted household member would need if you were away."
    actions={<Link className="btn-secondary" to="/household">Manage household members</Link>}>
    <EmergencyHandoffInbox key={s.householdId} />
    <WorkspaceLibrary key={`${s.householdId}:${s.spaceId}`} kind="handoff" empty={empty} createTitle="Household handoff" render={({ value, change, record, list, dirty }) => <HandoffPlan value={value} change={change} record={record} list={list} dirty={dirty} />} />
  </Page>;
}

function HandoffPlan({ value, change, record, list, dirty }: { value: Handoff; change: (value: Handoff) => void; record?: SavedWorkspace; list: WorkspaceList; dirty: boolean }) {
  const s = useSession();
  const [practice, setPractice] = useState(false);
  const [completed, setCompleted] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [uploading, setUploading] = useState(false);
  const received = !!record && !record.owned;
  const today = todayISO();
  const calendarUrl = scoped(s.householdId, `/calendar?from=${today}&to=${addDays(today, 29)}`, s.spaceId);
  const documentUrl = scoped(s.householdId, "/planning-workspaces/documents");
  const calendar = useLoad(() => received ? Promise.resolve({ items: [] as Bill[] }) : api<{ items: Bill[] }>(calendarUrl), [calendarUrl, received, s.tick]);
  const inventory = useLoad(() => received ? Promise.resolve({ documents: [] as Array<{ id: string; filename: string }> }) : api<{ documents: Array<{ id: string; filename: string }> }>(documentUrl), [documentUrl, received, s.tick]);
  const bills = (calendar.data?.items ?? []).filter((item) => (item.kind === "bill" || item.kind === "subscription") && ["expected", "overdue"].includes(item.status));
  const documents = inventory.data?.documents ?? [];
  const canDownload = record && !s.user?.privacyMode && !s.offline;

  async function download(document: { id: string; filename: string }) {
    if (!record) return;
    setError("");
    try { await downloadFile(scoped(s.householdId, `/planning-workspaces/${record.id}/document/${document.id}`), document.filename); }
    catch (caught) { setError(caught instanceof Error ? caught.message : "Could not open the document."); }
  }

  function add(bill: Bill) {
    const key = `bill:${bill.id}`;
    if (value.tasks.some((task) => task.key === key) || value.tasks.length >= 100) return;
    change({ ...value, tasks: [...value.tasks, { key, date: bill.date, label: `Handle ${bill.name}`.slice(0, 150), amountMinor: bill.amountMinor, owner: "", done: false }] });
  }

  const drill = <section className="card"><h2>Practice the handoff</h2>
    <button type="button" className="btn-secondary" onClick={() => { setPractice(!practice); setCompleted([]); }}>{practice ? "End practice" : "Start a practice run"}</button>
    {practice && <><p>Try each step and note any missing information. Practice checks reset when you leave this screen.</p><ul className="workspace-list">{value.tasks.map((task) => <li key={task.key}><label><input type="checkbox" checked={completed.includes(task.key)} onChange={(event) => setCompleted(event.target.checked ? [...completed, task.key] : completed.filter((item) => item !== task.key))} /> {task.label}</label></li>)}</ul><p role="status">{completed.length} of {value.tasks.length} steps practiced.</p></>}
  </section>;

  if (received) return <>
    <Notice>{record?.emergencyExpiresAt ? `Emergency access expires ${new Date(record.emergencyExpiresAt).toLocaleString()}.` : `Shared with this sign-in through ${value.expires}.`} The checklist reflects what the owner saved.</Notice>
    <section className="card"><h2>Bills and responsibilities</h2><WorkspaceTasks tasks={value.tasks} readOnly onChange={() => undefined} /></section>
    <section className="card"><h2>Contacts and instructions</h2><h3>Contacts</h3><p className="workspace-preline">{value.contacts || "No contacts shared."}</p><h3>Instructions</h3><p className="workspace-preline">{value.instructions || "No instructions shared."}</p>
      <h3>Shared documents</h3>{record?.documents?.length ? <ul className="workspace-list">{record.documents.map((doc) => <li key={doc.id}><button className="btn-secondary" type="button" disabled={!canDownload} onClick={() => download(doc)}>{doc.filename}</button></li>)}</ul> : <p>No documents available.</p>}
      {error && <ErrorNote message={error} />}
    </section>{drill}
  </>;

  return <>
    <section className="card"><h2>Access and expiration</h2>
      <div className="workspace-grid"><Field label="Share with"><select value={value.recipientId} onChange={(event) => change({ ...value, recipientId: event.target.value, expires: event.target.value ? value.expires || addDays(today, 30) : "" })}>
        <option value="">Private draft or revoke access</option>
        {value.recipientId && !list.recipients.some((item) => item.id === value.recipientId) && <option value={value.recipientId}>Previously selected member</option>}
        {list.recipients.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></Field>
      {value.recipientId && <Field label="Access expires after this date"><input type="date" min={today} max={addDays(today, 90)} value={value.expires} onChange={(event) => change({ ...value, expires: event.target.value })} /></Field>}</div>
      <p className="muted">Save to grant or revoke access. The recipient must sign in as a verified member and sees the selected handoff under All tools. Avoid entering passwords, recovery codes or full account numbers.</p>
    </section>
    {record?.owned && record.payload.kind === "handoff" && !record.payload.recipientId && !value.recipientId && !dirty &&
      <EmergencyHandoffSetup key={`${record.id}:${record.version}`} record={record} recipients={list.recipients} />}
    <section className="card"><h2>Bills and responsibilities</h2>
      <details><summary>Add from the next 30 days of scheduled bills</summary>
        {calendar.error && <ErrorNote message={calendar.error} />}
        {bills.length ? <ul className="workspace-list">{bills.map((bill) => <li key={bill.id}><span>{bill.date} · {bill.name} · <Money minor={bill.amountMinor} /></span><button type="button" className="btn-secondary" disabled={value.tasks.some((task) => task.key === `bill:${bill.id}`) || value.tasks.length >= 100} onClick={() => add(bill)}>Add to handoff</button></li>)}</ul> : <p>No upcoming bills found.</p>}
      </details>
      <WorkspaceTasks tasks={value.tasks} onChange={(tasks) => change({ ...value, tasks })} />
      <details><summary>Assign who handles a saved task</summary>{value.tasks.map((task) => <Field label={`Responsible person · ${task.label}`} key={task.key}><input maxLength={100} value={task.owner} onChange={(event) => change({ ...value, tasks: value.tasks.map((item) => item.key === task.key ? { ...item, owner: event.target.value } : item) })} /></Field>)}</details>
    </section>
    <section className="card"><h2>Contacts and documents</h2>
      <Field label="Contacts"><textarea maxLength={6000} value={value.contacts} onChange={(event) => change({ ...value, contacts: event.target.value })} /></Field>
      <Field label="Instructions"><textarea maxLength={6000} value={value.instructions} onChange={(event) => change({ ...value, instructions: event.target.value })} /></Field>
      <details><summary>Choose files to include ({value.documentIds.length} selected)</summary>
        {inventory.error && <ErrorNote message={inventory.error} />}
        <form className="row" onSubmit={async (event) => {
          event.preventDefault(); const form = event.currentTarget, body = new FormData(form);
          setUploading(true); setError("");
          try { await api(documentUrl, { method: "POST", body }, { queue: false }); form.reset(); s.bump(); }
          catch (caught) { setError(caught instanceof Error ? caught.message : "Could not upload the document."); }
          finally { setUploading(false); }
        }}><Field label="Upload a private document"><input name="file" type="file" accept=".pdf,.png,.jpg,.jpeg,.webp,.txt" required /></Field><button type="submit" className="btn-secondary" disabled={uploading || s.offline}>Upload privately</button></form>
        {error && <ErrorNote message={error} />}
        {documents.length ? <ul className="workspace-list">{documents.map((doc) => <li key={doc.id}><label><input type="checkbox" checked={value.documentIds.includes(doc.id)} disabled={value.documentIds.length >= 100 && !value.documentIds.includes(doc.id)} onChange={(event) => change({ ...value, documentIds: event.target.checked ? [...value.documentIds, doc.id] : value.documentIds.filter((id) => id !== doc.id) })} /> {doc.filename}</label></li>)}</ul> : <p>No available documents. Upload a private file to include it here.</p>}
        {value.documentIds.some((id) => !documents.some((doc) => doc.id === id)) && <button type="button" className="btn-quiet" onClick={() => change({ ...value, documentIds: value.documentIds.filter((id) => documents.some((doc) => doc.id === id)) })}>Remove unavailable file references</button>}
      </details>
    </section>{drill}
  </>;
}
