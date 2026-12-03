import { useEffect, useState, type ReactNode } from "react";
import type { WorkspacePayload, WorkspaceRecord } from "@budgetcents/domain";
import { api } from "../api.js";
import { minorToInput, parseAmount } from "../format.js";
import { scoped, useSession } from "../session.js";
import { ErrorNote, Field, Loading, Notice, useLoad } from "../ui.js";

export type SavedWorkspace = WorkspaceRecord & { documents?: Array<{ id: string; filename: string }>; emergencyExpiresAt?: string };
export type WorkspaceList = { records: SavedWorkspace[]; recipients: Array<{ id: string; name: string }> };

export function AmountField({ label, value, onValue, signed = false, currency }: { label: string; value: number | null; onValue: (value: number | null) => void; signed?: boolean; currency?: string }) {
  const session = useSession();
  const unit = currency ?? session.currency;
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState("");
  if (session.user?.privacyMode) return <Field label={label}><input value="Hidden" readOnly disabled /></Field>;
  return <Field label={label}><input inputMode="decimal" value={draft ?? (value == null ? "" : minorToInput(value, unit))} aria-invalid={!!error} onChange={(event) => {
    const input = event.target.value;
    setDraft(input); setError("");
    if (!input.trim()) { onValue(null); return; }
    try {
      const amount = parseAmount(input, unit);
      if ((!signed && amount < 0) || Math.abs(amount) > 1e13) throw new Error("outside range");
      onValue(amount);
    } catch { setError("Enter a valid amount."); }
  }} onBlur={() => { setDraft(null); setError(""); }} />{error && <small role="status">{error} The previous valid value is kept.</small>}</Field>;
}

export function useWorkspaces(refreshShared = false) {
  const session = useSession();
  const [refresh, setRefresh] = useState(0);
  const url = scoped(session.householdId, "/planning-workspaces", session.spaceId);
  useEffect(() => {
    if (!refreshShared || session.offline) return;
    const update = () => { if (!document.hidden) setRefresh((value) => value + 1); };
    const timer = window.setInterval(update, 15000);
    document.addEventListener("visibilitychange", update);
    return () => { window.clearInterval(timer); document.removeEventListener("visibilitychange", update); };
  }, [refreshShared, session.offline]);
  const state = useLoad(async () => ({ url, list: await api<WorkspaceList>(url, { cache: "no-store" }) }), [url, session.tick, session.incomingRevision, refresh, session.offline]);
  return { url, state, list: state.data?.url === url ? state.data.list : undefined };
}

export function WorkspaceLibrary<T extends WorkspacePayload>({ kind, empty, createTitle, render }: {
  kind: T["kind"]; empty: T; createTitle: string;
  render: (options: { value: T; change: (value: T) => void; record?: SavedWorkspace; list: WorkspaceList; busy: boolean; dirty: boolean }) => ReactNode;
}) {
  const session = useSession();
  const workspace = useWorkspaces(kind === "handoff" || kind === "group-expenses" || kind === "advisor-case");
  const [selection, setSelection] = useState("");
  const [record, setRecord] = useState<SavedWorkspace>();
  const [title, setTitle] = useState(createTitle);
  const [value, setValue] = useState<T>(empty);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState("");
  const [dirty, setDirty] = useState(false);
  const available = workspace.list?.records.filter((item) => item.payload.kind === kind) ?? [];
  const current = available.find((item) => item.id === selection);
  const receivedMissing = !!record && !record.owned && (!current || session.offline);

  function select(id: string) {
    if (dirty && !window.confirm("Discard unsaved changes to this planning record?")) return;
    const chosen = available.find((item) => item.id === id);
    setSelection(id); setRecord(chosen); setTitle(chosen?.title ?? createTitle);
    setValue(chosen ? chosen.payload as T : empty); setFeedback(""); setError(""); setDirty(false);
  }

  async function save() {
    setBusy(true); setError(""); setFeedback("");
    try {
      const saved = await api<SavedWorkspace>(workspace.url, { method: "POST", body: JSON.stringify({ id: record?.id, version: record?.version, title, payload: value }) }, { queue: false });
      setRecord(saved); setSelection(saved.id); setTitle(saved.title); setValue(saved.payload as T); setDirty(false); setFeedback("Saved."); session.bump();
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not save this planning record."); }
    finally { setBusy(false); }
  }

  async function remove() {
    if (!record || !window.confirm(`Delete ${record.title}?`)) return;
    setBusy(true); setError("");
    try {
      await api(scoped(session.householdId, `/planning-workspaces/${record.id}?version=${record.version}`, session.spaceId), { method: "DELETE" }, { queue: false });
      setRecord(undefined); setSelection(""); setTitle(createTitle); setValue(empty); setDirty(false); setFeedback("Deleted."); session.bump();
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Could not delete this planning record."); }
    finally { setBusy(false); }
  }

  if (!workspace.list) return workspace.state.error ? <ErrorNote message={workspace.state.error} onRetry={session.bump} /> : <Loading label="Opening workspace" />;
  const latest = kind === "advisor-case" && !dirty && current && record && current.version > record.version ? current : record;
  const displayRecord = record?.owned ? latest : current;
  const received = !!displayRecord && !displayRecord.owned;
  const canEdit = !received || (kind === "group-expenses" && displayRecord.canEdit);
  const groupChanged = kind === "group-expenses" && !!current && !!record && current.version > record.version;
  const advisorChanged = kind === "advisor-case" && !!current && !!record && current.version > record.version;
  return <>
    <div className="card row">
      <Field label="Saved records"><select value={selection} disabled={busy} onChange={(event) => select(event.target.value)}>
        <option value="">New record</option>
        {record && !current ? <option value={record.id}>{record.title}</option> : null}
        {available.map((item) => <option key={item.id} value={item.id}>{item.title}{item.owned ? "" : " · Shared with you"}</option>)}
      </select></Field>
      {received && !canEdit ? <strong>{displayRecord.title}</strong> : !receivedMissing ? <Field label="Record name"><input maxLength={150} value={title} disabled={busy} onChange={(event) => { setTitle(event.target.value); setDirty(true); }} /></Field> : null}
    </div>
    {groupChanged && canEdit && !receivedMissing && <Notice>There is a newer saved version of this group. <button className="btn-quiet" type="button" disabled={busy} onClick={() => select(selection)}>Load latest group</button></Notice>}
    {advisorChanged && dirty && canEdit && <Notice>The advisor discussion changed. <button className="btn-quiet" type="button" disabled={busy} onClick={() => select(selection)}>Load the latest record</button></Notice>}
    {receivedMissing ? <Notice kind="bad">This shared record is unavailable. Reconnect or ask the owner to verify access.</Notice> : <fieldset className="workspace-editor" disabled={busy || (kind === "group-expenses" && !canEdit)}>
      {render({ value: displayRecord && ((received && !canEdit) || (kind === "advisor-case" && !dirty && advisorChanged)) ? displayRecord.payload as T : value, change: (next) => {
        if (kind === "advisor-case" && !dirty && advisorChanged && current) setRecord(current);
        setValue(next); setDirty(true); setFeedback("");
      }, record: displayRecord, list: workspace.list, busy, dirty })}
    </fieldset>}
    {canEdit && !receivedMissing ? <div className="row workspace-save">
      <button className="btn" type="button" disabled={busy || groupChanged || advisorChanged || session.offline || !title.trim() || !dirty} onClick={save}>{kind === "handoff" && "recipientId" in value && value.recipientId ? "Save and share handoff" : "Save record"}</button>
      {record?.owned ? <button className="btn-quiet" type="button" disabled={busy || session.offline} onClick={remove}>Delete record</button> : null}
    </div> : null}
    {workspace.state.error && <ErrorNote message={workspace.state.error} onRetry={session.bump} />}
    {error && <ErrorNote message={error} />}{feedback && <p role="status">{feedback}</p>}
  </>;
}
