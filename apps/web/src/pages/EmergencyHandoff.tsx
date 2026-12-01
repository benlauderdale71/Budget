import { useState } from "react";
import { api } from "../api.js";
import { scoped, useAccess, useSession } from "../session.js";
import { ErrorNote, Field, Notice, useFormError, useLoad } from "../ui.js";
import type { SavedWorkspace, WorkspaceList } from "./PlanningWorkspace.js";

type Policy = {
  recordId: string; generation: string; owner: string; recipient: string; role: "owner" | "recipient" | "approver";
  approvals: number; approved: boolean; state: "inactive" | "expired" | "armed" | "waiting" | "released";
  releaseAt: string | null; expiresAt: string | null; receivedAt: string | null;
};
const time = (value: string) => new Date(value).toLocaleString();
const status = { inactive: "Inactive", expired: "Expired", armed: "Awaiting approvals", waiting: "Waiting period", released: "Access available" };

export function EmergencyHandoffInbox() {
  const session = useSession();
  const base = scoped(session.householdId, "/emergency-handoffs");
  const state = useLoad(() => api<{ policies: Policy[] }>(base, { cache: "no-store" }), [base, session.tick, session.incomingRevision]);
  const [pending, setPending] = useState<{ policy: Policy; action: "approve" | "revoke" }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function decide(policy: Policy, action: "approve" | "revoke" | "received") {
    setBusy(true); setError("");
    try {
      await api(`${base}/${policy.recordId}/decision`, { method: "POST", body: JSON.stringify({ generation: policy.generation, action }) }, { queue: false });
      setPending(undefined); session.bump();
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not update emergency handoff."); }
    finally { setBusy(false); }
  }
  return <details className="card" open={pending ? true : undefined}>
    <summary>Emergency access · {state.data?.policies.filter((p) => p.state === "armed" || p.state === "waiting" || p.state === "released").length ?? 0} active</summary>
    <button className="btn-quiet" type="button" disabled={session.offline} onClick={session.bump}>Refresh emergency status</button>
    {(error || state.error) && <ErrorNote message={error || state.error || ""} />}
    {session.offline ? <Notice>Reconnect to see emergency access and approvals.</Notice> : state.data?.policies.length ? <ul className="workspace-list">{state.data.policies.map((policy) => <li key={policy.recordId}>
      <strong>{policy.role === "owner" ? `Emergency access for ${policy.recipient}` : `${policy.owner}’s emergency handoff`}</strong>
      <span>{status[policy.state]} · {policy.approvals} of 2 approvals</span>
      {policy.state === "waiting" && policy.releaseAt && <span>Access opens {time(policy.releaseAt)}.</span>}
      {policy.state === "released" && policy.expiresAt && <span>Access ends {time(policy.expiresAt)}.</span>}
      {policy.receivedAt && <span>Recipient acknowledged receipt {time(policy.receivedAt)}.</span>}
      <div className="row">
        {policy.role === "approver" && policy.state === "armed" && <button type="button" className="btn-secondary" disabled={busy} onClick={() => setPending({ policy, action: "approve" })}>
          {policy.approved ? "Review approval" : "Review emergency approval"}</button>}
        {policy.role !== "recipient" && ["armed", "waiting", "released"].includes(policy.state) &&
          <button type="button" className="btn-quiet" disabled={busy} onClick={() => setPending({ policy, action: "revoke" })}>Revoke emergency access</button>}
        {policy.role === "recipient" && policy.state === "released" && <>
          <span>Open the handoff under Saved records below.</span>
          {!policy.receivedAt && <button type="button" className="btn-secondary" disabled={busy} onClick={() => void decide(policy, "received")}>Acknowledge receipt</button>}
        </>}
      </div>
      {pending?.policy.generation === policy.generation && <div className="card">
        <p>{pending.action === "approve" ? "Approve only after verifying the emergency using the process you agreed to with the owner. The waiting period starts when both contacts approve." : "Revoke this emergency release? This ends further access to the handoff."}</p>
        <button type="button" className="btn" disabled={busy} onClick={() => void decide(policy, pending.action)}>{pending.action === "approve" ? "I verified the emergency and approve" : "Confirm revocation"}</button>
        <button type="button" className="btn-quiet" disabled={busy} onClick={() => setPending(undefined)}>Cancel</button>
      </div>}
    </li>)}</ul> : state.data && <p>No emergency handoffs for this account.</p>}
  </details>;
}

export function EmergencyHandoffSetup({ record, recipients }: { record: SavedWorkspace; recipients: WorkspaceList["recipients"] }) {
  const session = useSession();
  const access = useAccess();
  const form = useFormError();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  if (!access.canWrite) return null;
  return <details className="card">
    <summary>Set up an emergency release for this saved handoff</summary>
    <p>Choose three verified household members. Two contacts must independently approve within seven days of each other before the waiting period starts. Only the designated recipient gets the saved handoff. Saving a new version invalidates this release.</p>
    {recipients.length < 3 ? <p>Three other verified members are needed to set up an emergency release.</p> : <form onSubmit={(event) => form.run(event, async () => {
      const data = new FormData(event.currentTarget);
      const selected = [data.get("recipient"), data.get("approver1"), data.get("approver2")];
      if (new Set(selected).size !== 3) throw new Error("Choose a different person for each role.");
      setBusy(true); setNotice("");
      try {
        await api(scoped(session.householdId, `/emergency-handoffs/${record.id}/arm`), { method: "POST", body: JSON.stringify({
          version: record.version, recipient: selected[0], approvers: selected.slice(1), delayHours: Number(data.get("delay")),
          accessDays: Number(data.get("days")), consent: data.get("consent") === "on",
        }) }, { queue: false });
        setNotice("Emergency access armed. Review approvals and revoke access from Emergency access above."); session.bump();
      } finally { setBusy(false); }
    })}>
      <div className="workspace-grid">
        {[["recipient", "Recipient"], ["approver1", "First verifying contact"], ["approver2", "Second verifying contact"]].map(([name, label]) =>
          <Field key={name} label={label}><select name={name} required><option value="">Choose a member</option>{recipients.map((person) =>
            <option key={person.id} value={person.id}>{person.name}</option>)}</select></Field>)}
        <Field label="Wait after both approvals"><select name="delay" defaultValue="48"><option value="24">24 hours</option><option value="48">48 hours</option><option value="72">72 hours</option></select></Field>
        <Field label="Days the recipient can access the handoff"><input name="days" type="number" min={1} max={30} defaultValue={7} required /></Field>
      </div>
      <label><input name="consent" type="checkbox" required /> I authorize release of the current saved version after both contacts approve and the waiting period ends.</label>
      {form.error && <ErrorNote message={form.error} />}
      {notice && <Notice>{notice}</Notice>}
      <p><button className="btn" disabled={busy || session.offline}>Arm emergency access</button></p>
    </form>}
  </details>;
}
