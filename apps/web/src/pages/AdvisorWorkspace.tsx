import { useState } from "react";
import { addDays } from "@budgetcents/domain/dates";
import type { WorkspacePayload } from "@budgetcents/domain/household-planning";
import { api } from "../api.js";
import { todayISO } from "../format.js";
import { scoped, useSession } from "../session.js";
import { ErrorNote, Field, Money, Notice, Page, useFormError } from "../ui.js";
import { AmountField, WorkspaceLibrary, type SavedWorkspace, type WorkspaceList } from "./PlanningWorkspace.js";

type AdvisorRecord = Extract<WorkspacePayload, { kind: "advisor-case" }>;
const empty: AdvisorRecord = { kind: "advisor-case", recipientId: "", expires: "", agenda: "", meeting: "", metrics: [], messages: [] };

export function AdvisorWorkspace() {
  const session = useSession();
  return <Page title="Advisor workspace" lede="Prepare a meeting, choose which figures to share, and discuss follow-up with a trusted household member you’ve chosen as your advisor.">
    <WorkspaceLibrary key={`${session.householdId}:${session.spaceId}`} kind="advisor-case" empty={empty} createTitle="Advisor discussion"
      render={({ value, change, record, list, dirty }) => <AdvisorDiscussion key={record?.id ?? "new"} value={value} change={change} record={record} list={list} dirty={dirty} />} />
  </Page>;
}

function AdvisorDiscussion({ value, change, record, list, dirty }: { value: AdvisorRecord; change: (value: AdvisorRecord) => void; record?: SavedWorkspace; list: WorkspaceList; dirty: boolean }) {
  const session = useSession();
  const [busy, setBusy] = useState(false);
  const form = useFormError();
  const received = record && !record.owned;
  const today = todayISO();
  const hidden = Boolean(session.user?.privacyMode);
  const meeting = value.meeting ? new Date(value.meeting) : null;
  const localMeeting = meeting ? new Date(meeting.getTime() - meeting.getTimezoneOffset() * 60000).toISOString().slice(0, 16) : "";
  return <>
    {received ? <Notice>Shared with you through {value.expires}. You can add to the discussion.</Notice> : <section className="card">
      <h2>Meeting and sharing</h2>
      <Field label="Verified advisor"><select value={value.recipientId} onChange={(event) => change({ ...value, recipientId: event.target.value, expires: event.target.value ? value.expires || addDays(today, 30) : "" })}>
        <option value="">Private workspace or revoke access</option>{list.recipients.map((member) => <option value={member.id} key={member.id}>{member.name}</option>)}</select></Field>
      {value.recipientId && <Field label="Access expires after"><input type="date" min={today} max={addDays(today, 90)} value={value.expires} onChange={(event) => change({ ...value, expires: event.target.value })} /></Field>}
      <Field label="Meeting time"><input type="datetime-local" value={localMeeting} onChange={(event) => change({ ...value, meeting: event.target.value ? new Date(event.target.value).toISOString() : "" })} /></Field>
      <Field label="Agenda and topics"><textarea maxLength={6000} value={hidden ? "" : value.agenda} disabled={hidden} onChange={(event) => change({ ...value, agenda: event.target.value })} /></Field>
      <p>Saving shares the agenda, meeting time, figures and discussion in this workspace. Use a new workspace for a different advisor.</p>
    </section>}
    {received && !hidden && <section className="card"><h2>Meeting agenda</h2>
      {meeting && <p>{meeting.toLocaleString()}</p>}<p className="workspace-preline">{value.agenda || "No agenda entered."}</p>
    </section>}
    <section className="card"><h2>Figures to review</h2>
      {value.metrics.map((metric) => received ? <p key={metric.key}>{metric.label} <Money minor={metric.amountMinor} currency={metric.currency} /></p>
        : <div className="workspace-grid" key={metric.key}>
          <Field label="Name of figure"><input maxLength={150} value={metric.label} onChange={(event) => change({ ...value, metrics: value.metrics.map((row) => row.key === metric.key ? { ...row, label: event.target.value } : row) })} /></Field>
          <AmountField label="Amount" signed currency={metric.currency} value={metric.amountMinor} onValue={(minor) => change({ ...value, metrics: value.metrics.map((row) => row.key === metric.key ? { ...row, amountMinor: minor ?? 0 } : row) })} />
          <button type="button" className="btn-quiet" onClick={() => change({ ...value, metrics: value.metrics.filter((row) => row.key !== metric.key) })}>Remove figure</button>
        </div>)}
      {!received && <button type="button" className="btn-secondary" disabled={value.metrics.length >= 20 || hidden} onClick={() => change({ ...value,
        metrics: [...value.metrics, { key: crypto.randomUUID(), label: "", amountMinor: 0, currency: session.currency }],
      })}>Add a figure to share</button>}
    </section>
    {!hidden && <section className="card"><h2>Discussion and follow-up</h2>
      <ul className="workspace-list">{value.messages.map((message) => <li key={message.id}>
        <strong>{message.by === "owner" ? "Workspace owner" : "Advisor"} · {new Date(message.sentAt).toLocaleString()}</strong><p className="workspace-preline">{message.text}</p>
      </li>)}</ul>
      {record && !dirty && !session.offline && <form onSubmit={(event) => form.run(event, async () => {
        const element = event.currentTarget;
        const fields = new FormData(element);
        setBusy(true);
        try {
          await api(scoped(session.householdId, `/planning-workspaces/${record.id}/advisor-message`), { method: "POST", body: JSON.stringify({ text: fields.get("message") }) }, { queue: false });
          element.reset(); session.bump();
        } finally { setBusy(false); }
      })}>
        <Field label="Add a question, recommendation or next step"><textarea name="message" required maxLength={2000} disabled={busy} /></Field>
        <button className="btn-secondary" disabled={busy}>Post to this workspace</button>
      </form>}
      {form.error && <ErrorNote message={form.error} />}
    </section>}
  </>;
}
